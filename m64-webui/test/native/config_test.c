#define M64P_CORE_PROTOTYPES 1
#include "api/config.h"
#include "api/m64p_config.h"
#include "api/callbacks.h"
#include "../../code/src/mupen64plus-rsp-cxd4/config.h"

#include <assert.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>

unsigned char rsp_conf[32];

#ifdef HAVE_THR_AL
static unsigned vi_queries;

unsigned angrylion_get_vi(void)
{
    assert(++vi_queries == 1);
    return 1;
}
#endif

/* Fail a single allocation. Match strings by content, not by allocation order. */
static int fail_malloc;
static const char *fail_copy;
static size_t live_allocations;

static void *allocated(void *memory)
{
    if (memory)
        ++live_allocations;
    return memory;
}

void config_free(void *memory)
{
    if (memory) {
        assert(live_allocations > 0);
        --live_allocations;
    }
    free(memory);
}

void *config_malloc(size_t size)
{
    if (!fail_malloc)
        return allocated(malloc(size));
    fail_malloc = 0;
    errno = ENOMEM;
    return NULL;
}

char *config_strdup(const char *text)
{
    if (!fail_copy || strcmp(text, fail_copy) != 0)
        return allocated(strdup(text));
    fail_copy = NULL;
    errno = ENOMEM;
    return NULL;
}

static const char *expected_error;

static void on_error(void *context, int level, const char *message)
{
    assert(context == &expected_error && level == M64MSG_ERROR);
    assert(expected_error && strstr(message, expected_error));
    expected_error = NULL;
}

#define EXPECT_ERROR(text, condition) do { \
    expected_error = (text);              \
    assert(condition);                    \
    assert(expected_error == NULL);       \
} while (0)

static void check_uninitialized(void)
{
    m64p_handle section = NULL;
    m64p_type type = M64TYPE_STRING;
    int value = 99;

    assert(ConfigShutdown() == M64ERR_NOT_INIT);
    assert(ConfigOpenSection("Core", &section) == M64ERR_NOT_INIT);
    assert(section == NULL);
    assert(ConfigListSections(NULL, NULL) == M64ERR_NOT_INIT);
    assert(ConfigListParameters(NULL, NULL, NULL) == M64ERR_NOT_INIT);
    assert(ConfigDeleteSection("Core") == M64ERR_NOT_INIT);
    assert(ConfigSaveFile() == M64ERR_NOT_INIT);
    assert(ConfigRevertChanges("Core") == M64ERR_NOT_INIT);
    assert(ConfigSetParameter(NULL, "Key", M64TYPE_INT, &value) == M64ERR_NOT_INIT);
    assert(ConfigGetParameter(NULL, "Key", M64TYPE_INT, &value, sizeof(value)) == M64ERR_NOT_INIT);
    assert(ConfigGetParameterType(NULL, "Key", &type) == M64ERR_NOT_INIT);
    assert(type == M64TYPE_STRING && value == 99);
    assert(ConfigGetParameterHelp(NULL, "Key") == NULL);
    assert(ConfigSetDefaultInt(NULL, "Key", 1, NULL) == M64ERR_NOT_INIT);
    assert(ConfigSetDefaultFloat(NULL, "Key", 1.0f, NULL) == M64ERR_NOT_INIT);
    assert(ConfigSetDefaultBool(NULL, "Key", 1, NULL) == M64ERR_NOT_INIT);
    assert(ConfigSetDefaultString(NULL, "Key", "Value", NULL) == M64ERR_NOT_INIT);
    EXPECT_ERROR("not initialized", ConfigHasUnsavedChanges(NULL) == 0);
    EXPECT_ERROR("ConfigGetParamInt", ConfigGetParamInt(NULL, "Key") == 0);
    EXPECT_ERROR("ConfigGetParamFloat", ConfigGetParamFloat(NULL, "Key") == 0.0f);
    EXPECT_ERROR("ConfigGetParamBool", ConfigGetParamBool(NULL, "Key") == 0);
    EXPECT_ERROR("ConfigGetParamString", !strcmp(ConfigGetParamString(NULL, "Key"), ""));
}

static m64p_handle open_section(const char *name)
{
    m64p_handle section = NULL;
    assert(ConfigOpenSection(name, &section) == M64ERR_SUCCESS);
    assert(section != NULL);
    return section;
}

static void next_section(void *context, const char *name)
{
    const char *const **next = context;
    assert(**next && !strcmp(**next, name));
    ++*next;
}

static void check_sections(const char *const *names)
{
    assert(ConfigListSections(&names, next_section) == M64ERR_SUCCESS);
    assert(*names == NULL);
}

static void next_parameter(void *context, const char *name, m64p_type type)
{
    static const char *const names[] = {"Count", "Speed", "Enabled", "Profile"};
    static const m64p_type types[] = {M64TYPE_INT, M64TYPE_FLOAT, M64TYPE_BOOL, M64TYPE_STRING};
    unsigned *index = context;
    assert(*index < 4 && !strcmp(names[*index], name) && types[*index] == type);
    ++*index;
}

static void check_values(m64p_handle core)
{
    unsigned count = 0;
    int integer = 0, boolean = 0;
    float number = 0.0f;
    char string[16];
    m64p_type type;
    assert(ConfigListParameters(core, &count, next_parameter) == M64ERR_SUCCESS);
    assert(count == 4);
    assert(ConfigGetParameterType(core, "PROFILE", &type) == M64ERR_SUCCESS && type == M64TYPE_STRING);
    assert(!strcmp(ConfigGetParameterHelp(core, "count"), "Item count"));
    assert(ConfigGetParameterHelp(core, "Speed") == NULL);
    assert(ConfigGetParameter(core, "COUNT", M64TYPE_INT, &integer, sizeof(integer)) == M64ERR_SUCCESS);
    assert(ConfigGetParameter(core, "Speed", M64TYPE_FLOAT, &number, sizeof(number)) == M64ERR_SUCCESS);
    assert(ConfigGetParameter(core, "Enabled", M64TYPE_BOOL, &boolean, sizeof(boolean)) == M64ERR_SUCCESS);
    assert(ConfigGetParameter(core, "Profile", M64TYPE_STRING, string, sizeof(string)) == M64ERR_SUCCESS);
    assert(integer == -7 && number == 2.75f && boolean == 1 && !strcmp(string, "12.5"));
}

static void set_values(m64p_handle core)
{
    char profile[] = "12.5";
    char help[] = "Item count";
    assert(ConfigSetDefaultInt(core, "Count", 3, help) == M64ERR_SUCCESS);
    assert(ConfigSetDefaultFloat(core, "Speed", 1.5f, NULL) == M64ERR_SUCCESS);
    assert(ConfigSetDefaultBool(core, "Enabled", 0, NULL) == M64ERR_SUCCESS);
    assert(ConfigSetDefaultString(core, "Profile", "TrUe", NULL) == M64ERR_SUCCESS);
    help[0] = 'X';
    assert(ConfigGetParamInt(core, "Count") == 3);
    assert(ConfigGetParamFloat(core, "Speed") == 1.5f);
    assert(ConfigGetParamFloat(core, "Enabled") == 0.0f);
    assert(!strcmp(ConfigGetParamString(core, "Enabled"), "False"));
    assert(ConfigGetParamBool(core, "Profile") == 1);

    assert(ConfigSetParameter(core, "count", M64TYPE_INT, &(int){-7}) == M64ERR_SUCCESS);
    assert(ConfigSetParameter(core, "Speed", M64TYPE_FLOAT, &(float){2.75f}) == M64ERR_SUCCESS);
    assert(ConfigSetParameter(core, "Enabled", M64TYPE_BOOL, &(int){-2}) == M64ERR_SUCCESS);
    assert(ConfigSetParameter(core, "Profile", M64TYPE_STRING, profile) == M64ERR_SUCCESS);
    profile[0] = '0';
    /* Defaults never overwrite existing keys, even with a different type. */
    assert(ConfigSetDefaultInt(core, "profile", 3, NULL) == M64ERR_SUCCESS);
    assert(ConfigSetDefaultFloat(core, "Count", 0.0f, "Changed") == M64ERR_SUCCESS);
    assert(ConfigSetDefaultBool(core, "Speed", 1, NULL) == M64ERR_SUCCESS);
    assert(ConfigSetDefaultString(core, "Enabled", "False", NULL) == M64ERR_SUCCESS);
    check_values(core);
}

static void check_conversions(m64p_handle core)
{
    int integer = 99;
    float number = 99.0f;
    char text[8] = "guard";
    assert(ConfigGetParameter(core, "Speed", M64TYPE_INT, &integer, sizeof(integer)) == M64ERR_SUCCESS);
    assert(integer == 2);
    assert(ConfigGetParameter(core, "Count", M64TYPE_FLOAT, &number, sizeof(number)) == M64ERR_SUCCESS);
    assert(number == -7.0f);
    assert(ConfigGetParameter(core, "Count", M64TYPE_BOOL, &integer, sizeof(integer)) == M64ERR_SUCCESS);
    assert(integer == 1);
    assert(ConfigGetParameter(core, "Enabled", M64TYPE_STRING, text, sizeof(text)) == M64ERR_SUCCESS);
    assert(!strcmp(text, "True"));
    assert(ConfigGetParameter(core, "Profile", M64TYPE_STRING, text, 3) == M64ERR_SUCCESS);
    assert(!memcmp(text, "12\0e", 4));
    assert(ConfigGetParameter(core, "Profile", M64TYPE_STRING, text, 1) == M64ERR_SUCCESS);
    assert(text[0] == '\0' && text[1] == '2');

    /* The convenience getters allow conversions rejected by the typed API. */
    assert(ConfigGetParamInt(core, "Enabled") == 1);
    assert(ConfigGetParamInt(core, "Profile") == 12);
    assert(ConfigGetParamFloat(core, "Enabled") == 1.0f);
    assert(ConfigGetParamFloat(core, "Profile") == 12.5f);
    assert(ConfigGetParamBool(core, "Speed") == 1);
    assert(ConfigGetParamBool(core, "Profile") == 0);
    assert(!strcmp(ConfigGetParamString(core, "Count"), "-7"));
    assert(!strcmp(ConfigGetParamString(core, "Speed"), "2.750000"));
}

static void check_foreign_handle(m64p_handle core)
{
    unsigned char other = 42;
    m64p_handle handle = &other;
    int value = 123;
    unsigned calls = 0;
    m64p_type type = M64TYPE_FLOAT;

    assert(ConfigListParameters(handle, &calls, next_parameter) == M64ERR_INPUT_INVALID);
    assert(calls == 0);
    assert(ConfigSetParameter(handle, "Count", M64TYPE_INT, &value) == M64ERR_INPUT_INVALID);
    assert(ConfigGetParameter(handle, "Count", M64TYPE_INT, &value, sizeof(value)) == M64ERR_INPUT_INVALID);
    assert(ConfigGetParameterType(handle, "Count", &type) == M64ERR_INPUT_INVALID);
    assert(value == 123 && type == M64TYPE_FLOAT);
    assert(ConfigGetParameterHelp(handle, "Count") == NULL);
    assert(ConfigSetDefaultInt(handle, "Count", 1, NULL) == M64ERR_INPUT_INVALID);
    assert(ConfigSetDefaultFloat(handle, "Speed", 2.5f, NULL) == M64ERR_INPUT_INVALID);
    assert(ConfigSetDefaultBool(handle, "Enabled", 1, NULL) == M64ERR_INPUT_INVALID);
    assert(ConfigSetDefaultString(handle, "Profile", "other", NULL) == M64ERR_INPUT_INVALID);
    EXPECT_ERROR("ConfigSectionHandle invalid", ConfigGetParamInt(handle, "Count") == 0);
    EXPECT_ERROR("ConfigSectionHandle invalid", ConfigGetParamFloat(handle, "Speed") == 0.0f);
    EXPECT_ERROR("ConfigSectionHandle invalid", ConfigGetParamBool(handle, "Enabled") == 0);
    EXPECT_ERROR("ConfigSectionHandle invalid", ConfigGetParamString(handle, "Profile")[0] == '\0');
    assert(other == 42 && !ConfigHasUnsavedChanges(NULL));
    check_values(core);
}

static void check_rejections(m64p_handle core)
{
    int i = 99;
    float f = 99.0f;
    char text[] = "guard";
    m64p_type type = M64TYPE_BOOL;
    const m64p_type invalid[] = {(m64p_type)-1, (m64p_type)0, (m64p_type)5};
    for (unsigned n = 0; n < sizeof(invalid) / sizeof(invalid[0]); ++n) {
        assert(ConfigSetParameter(core, "Profile", invalid[n], &i) == M64ERR_INPUT_ASSERT);
        assert(ConfigSetParameter(core, "Missing", invalid[n], &i) == M64ERR_INPUT_ASSERT);
        assert(ConfigGetParameter(core, "Count", invalid[n], &i, sizeof(i)) == M64ERR_INPUT_ASSERT);
        assert(i == 99 && !ConfigHasUnsavedChanges(NULL));
        check_values(core);
    }
    assert(ConfigSetParameter(NULL, "Key", M64TYPE_INT, &i) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetParameter(core, NULL, M64TYPE_INT, &i) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetParameter(core, "Count", M64TYPE_INT, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigGetParameter(NULL, "Key", M64TYPE_INT, &i, sizeof(i)) == M64ERR_INPUT_ASSERT);
    assert(ConfigGetParameter(core, NULL, M64TYPE_INT, &i, sizeof(i)) == M64ERR_INPUT_ASSERT);
    assert(ConfigGetParameter(core, "Count", M64TYPE_INT, NULL, sizeof(i)) == M64ERR_INPUT_ASSERT);
    assert(ConfigGetParameter(core, "Missing", M64TYPE_INT, &i, sizeof(i)) == M64ERR_INPUT_NOT_FOUND);
    assert(ConfigGetParameter(core, "Count", M64TYPE_INT, &i, sizeof(i) - 1) == M64ERR_INPUT_INVALID);
    assert(ConfigGetParameter(core, "Speed", M64TYPE_FLOAT, &f, sizeof(f) - 1) == M64ERR_INPUT_INVALID);
    assert(ConfigGetParameter(core, "Enabled", M64TYPE_BOOL, &i, sizeof(i) - 1) == M64ERR_INPUT_INVALID);
    assert(ConfigGetParameter(core, "Profile", M64TYPE_STRING, text, 0) == M64ERR_INPUT_INVALID);
    assert(ConfigGetParameter(core, "Profile", M64TYPE_INT, &i, sizeof(i)) == M64ERR_WRONG_TYPE);
    assert(ConfigGetParameter(core, "Enabled", M64TYPE_FLOAT, &f, sizeof(f)) == M64ERR_WRONG_TYPE);
    assert(ConfigGetParameter(core, "Speed", M64TYPE_BOOL, &i, sizeof(i)) == M64ERR_WRONG_TYPE);
    assert(ConfigGetParameter(core, "Count", M64TYPE_STRING, text, sizeof(text)) == M64ERR_WRONG_TYPE);
    assert(i == 99 && f == 99.0f && !strcmp(text, "guard"));
    assert(ConfigGetParameterType(NULL, "Count", &type) == M64ERR_INPUT_ASSERT);
    assert(ConfigGetParameterType(core, NULL, &type) == M64ERR_INPUT_ASSERT);
    assert(ConfigGetParameterType(core, "Count", NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigGetParameterType(core, "Missing", &type) == M64ERR_INPUT_NOT_FOUND);
    assert(type == M64TYPE_BOOL);
    assert(!ConfigGetParameterHelp(NULL, "Count") && !ConfigGetParameterHelp(core, NULL));
    assert(!ConfigGetParameterHelp(core, "Missing"));
    assert(ConfigSetDefaultInt(NULL, "Key", 1, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetDefaultFloat(NULL, "Key", 1.0f, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetDefaultBool(NULL, "Key", 1, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetDefaultString(NULL, "Key", "value", NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetDefaultInt(core, NULL, 1, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetDefaultFloat(core, NULL, 1.0f, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetDefaultBool(core, NULL, 1, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetDefaultString(core, NULL, "value", NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigSetDefaultString(core, "Key", NULL, NULL) == M64ERR_INPUT_ASSERT);
    assert(!ConfigHasUnsavedChanges(NULL));
    check_values(core);

    EXPECT_ERROR("Input assertion", ConfigGetParamInt(NULL, "Count") == 0);
    EXPECT_ERROR("Input assertion", ConfigGetParamBool(NULL, "Enabled") == 0);
    EXPECT_ERROR("Input assertion", ConfigGetParamFloat(NULL, "Speed") == 0.0f);
    EXPECT_ERROR("Input assertion", ConfigGetParamString(NULL, "Profile")[0] == '\0');
    EXPECT_ERROR("Input assertion", ConfigGetParamInt(core, NULL) == 0);
    EXPECT_ERROR("Input assertion", ConfigGetParamBool(core, NULL) == 0);
    EXPECT_ERROR("Input assertion", ConfigGetParamFloat(core, NULL) == 0.0f);
    EXPECT_ERROR("Input assertion", ConfigGetParamString(core, NULL)[0] == '\0');
    EXPECT_ERROR("Missing", ConfigGetParamInt(core, "Missing") == 0);
    EXPECT_ERROR("Missing", ConfigGetParamFloat(core, "Missing") == 0.0f);
    EXPECT_ERROR("Missing", ConfigGetParamBool(core, "Missing") == 0);
    EXPECT_ERROR("Missing", ConfigGetParamString(core, "Missing")[0] == '\0');
}

/* Rebuild the saved sequence so a name or comment is the only difference. */
static void rebuild_core(const char *key, const char *help)
{
    m64p_handle core = open_section("Core");
    assert(ConfigSetDefaultInt(core, key, -7, help) == M64ERR_SUCCESS);
    assert(ConfigSetDefaultFloat(core, "Speed", 2.75f, NULL) == M64ERR_SUCCESS);
    assert(ConfigSetDefaultBool(core, "Enabled", 1, NULL) == M64ERR_SUCCESS);
    assert(ConfigSetDefaultString(core, "Profile", "12.5", NULL) == M64ERR_SUCCESS);
}

static void check_snapshot(m64p_handle core)
{
    /* Reverting replaces the section. Only use handles obtained after the revert. */
    assert(ConfigSetParameter(core, "Count", M64TYPE_INT, &(int){0}) == M64ERR_SUCCESS);
    assert(ConfigHasUnsavedChanges("CORE") && !ConfigHasUnsavedChanges("Video"));
    assert(ConfigSetParameter(core, "Count", M64TYPE_INT, &(int){-7}) == M64ERR_SUCCESS);
    assert(!ConfigHasUnsavedChanges(NULL));
    assert(ConfigSetParameter(core, "Speed", M64TYPE_FLOAT, &(float){0.0f}) == M64ERR_SUCCESS);
    assert(ConfigHasUnsavedChanges(""));
    assert(ConfigSetParameter(core, "Speed", M64TYPE_FLOAT, &(float){2.75f}) == M64ERR_SUCCESS);
    assert(!ConfigHasUnsavedChanges(NULL));
    assert(ConfigSetParameter(core, "Enabled", M64TYPE_BOOL, &(int){0}) == M64ERR_SUCCESS);
    assert(ConfigHasUnsavedChanges("Core"));
    assert(ConfigSetParameter(core, "Enabled", M64TYPE_BOOL, &(int){1}) == M64ERR_SUCCESS);
    assert(!ConfigHasUnsavedChanges(NULL));
    assert(ConfigSetParameter(core, "Profile", M64TYPE_STRING, "new") == M64ERR_SUCCESS);
    assert(ConfigHasUnsavedChanges("Core"));
    /* Saving another section must not commit or discard Core's pending edits. */
    assert(ConfigSaveSection("Video") == M64ERR_SUCCESS);
    assert(!ConfigHasUnsavedChanges("Video") && ConfigHasUnsavedChanges("Core"));
    assert(!strcmp(ConfigGetParamString(core, "Profile"), "new"));
    assert(ConfigRevertChanges("cOre") == M64ERR_SUCCESS);
    core = open_section("Core");
    check_values(core);
    assert(!ConfigHasUnsavedChanges(NULL));
    assert(ConfigSetParameter(core, "Profile", M64TYPE_INT, &(int){12}) == M64ERR_SUCCESS);
    assert(ConfigGetParamInt(core, "Profile") == 12 && ConfigHasUnsavedChanges("Core"));
    assert(ConfigRevertChanges("Core") == M64ERR_SUCCESS);
    core = open_section("Core");
    assert(ConfigSetParameter(core, "New", M64TYPE_STRING, "extra") == M64ERR_SUCCESS);
    assert(ConfigHasUnsavedChanges("Core"));
    assert(ConfigDeleteSection("CORE") == M64ERR_SUCCESS);
    check_sections((const char *[]){"audio", "Video", NULL});
    assert(ConfigHasUnsavedChanges(NULL));
    assert(ConfigRevertChanges("Core") == M64ERR_INPUT_NOT_FOUND);
    open_section("Core");
    assert(ConfigHasUnsavedChanges("Core"));
    rebuild_core("Other", "Item count");
    assert(ConfigHasUnsavedChanges("Core"));
    assert(ConfigDeleteSection("Core") == M64ERR_SUCCESS);
    rebuild_core("Count", "Different help");
    assert(ConfigHasUnsavedChanges("Core"));
    assert(ConfigRevertChanges("Core") == M64ERR_SUCCESS);
    check_values(open_section("Core"));
    check_sections((const char *[]){"audio", "Core", "Video", NULL});
    assert(!ConfigHasUnsavedChanges(""));

    /* Reverting a section also removes help and keys absent in the snapshot. */
    assert(ConfigDeleteSection("Core") == M64ERR_SUCCESS);
    core = open_section("Core");
    assert(ConfigSetDefaultInt(core, "Count", -7, "Item count") == M64ERR_SUCCESS);
    assert(ConfigSetDefaultFloat(core, "Speed", 2.75f, "New help") == M64ERR_SUCCESS);
    assert(ConfigHasUnsavedChanges("Core"));
    assert(ConfigRevertChanges("Core") == M64ERR_SUCCESS);
    check_values(open_section("Core"));
}

static void check_allocation_failures(m64p_handle core)
{
    m64p_handle section = NULL;
    fail_malloc = 1;
    assert(ConfigOpenSection("Temp", &section) == M64ERR_NO_MEMORY && !fail_malloc);
    fail_copy = "Temp";
    assert(ConfigOpenSection("Temp", &section) == M64ERR_NO_MEMORY && !fail_copy);
    assert(section == NULL);
    fail_malloc = 1;
    assert(ConfigSetParameter(core, "New", M64TYPE_INT, &(int){7}) == M64ERR_NO_MEMORY && !fail_malloc);
    fail_copy = "Key";
    assert(ConfigSetDefaultInt(core, "Key", 1, NULL) == M64ERR_NO_MEMORY && !fail_copy);
    fail_copy = "Help";
    assert(ConfigSetDefaultFloat(core, "Key", 1.0f, "Help") == M64ERR_NO_MEMORY && !fail_copy);
    fail_malloc = 1;
    assert(ConfigSetDefaultBool(core, "Key", 1, NULL) == M64ERR_NO_MEMORY && !fail_malloc);
    fail_copy = "Key";
    assert(ConfigSetDefaultString(core, "Key", "text", NULL) == M64ERR_NO_MEMORY && !fail_copy);
    fail_copy = "text";
    assert(ConfigSetDefaultString(core, "Key", "text", NULL) == M64ERR_NO_MEMORY && !fail_copy);
    assert(!ConfigHasUnsavedChanges(NULL));
    check_values(core);

    assert(ConfigSetParameter(core, "Count", M64TYPE_INT, &(int){8}) == M64ERR_SUCCESS);
    fail_malloc = 1;
    assert(ConfigRevertChanges("Core") == M64ERR_NO_MEMORY && !fail_malloc);
    fail_copy = "Speed";
    assert(ConfigRevertChanges("Core") == M64ERR_NO_MEMORY && !fail_copy);
    /* If copying the saved string fails, the partially restored section
     * must release all its storage and leave the active edits intact. */
    size_t before_revert = live_allocations;
    fail_copy = "12.5";
    assert(ConfigRevertChanges("Core") == M64ERR_NO_MEMORY && !fail_copy);
    assert(live_allocations == before_revert);
    assert(!strcmp(ConfigGetParamString(core, "Profile"), "12.5"));
    assert(ConfigGetParamInt(core, "Count") == 8 && ConfigHasUnsavedChanges("Core"));
    assert(ConfigRevertChanges("Core") == M64ERR_SUCCESS);
    core = open_section("Core");
    check_values(core);

    /* A failed replacement preserves the old value and the clean state. */
    fail_copy = "replacement";
    assert(ConfigSetParameter(core, "Profile", M64TYPE_STRING, "replacement") == M64ERR_NO_MEMORY);
    assert(!fail_copy);
    assert(!ConfigHasUnsavedChanges("Core"));
    check_values(core);

    /* Neither a failed value allocation nor a failed key allocation adds a key. */
    size_t before_insert = live_allocations;
    fail_copy = "replacement";
    assert(ConfigSetParameter(core, "New", M64TYPE_STRING, "replacement") == M64ERR_NO_MEMORY && !fail_copy);
    fail_copy = "New";
    assert(ConfigSetParameter(core, "New", M64TYPE_STRING, "replacement") == M64ERR_NO_MEMORY && !fail_copy);
    assert(live_allocations == before_insert);
    check_values(core);

    assert(ConfigSetParameter(core, "Profile", M64TYPE_STRING, "replacement") == M64ERR_SUCCESS);
    assert(ConfigHasUnsavedChanges("Core"));
    assert(ConfigSaveFile() == M64ERR_SUCCESS && !ConfigHasUnsavedChanges(NULL));
    assert(ConfigSetParameter(core, "Profile", M64TYPE_STRING, "edited") == M64ERR_SUCCESS);
    assert(ConfigRevertChanges("Core") == M64ERR_SUCCESS);
    core = open_section("Core");
    assert(!strcmp(ConfigGetParamString(core, "Profile"), "replacement"));

    /* A failed snapshot does not discard the previously saved settings. */
    assert(ConfigSetParameter(core, "Count", M64TYPE_INT, &(int){8}) == M64ERR_SUCCESS);
    size_t before_save = live_allocations;
    fail_copy = "Speed";
    assert(ConfigSaveFile() == M64ERR_NO_MEMORY);
    assert(!fail_copy && ConfigHasUnsavedChanges("Core"));
    assert(live_allocations == before_save);
    assert(ConfigGetParamInt(core, "Count") == 8);
    assert(ConfigRevertChanges("Core") == M64ERR_SUCCESS);
    core = open_section("Core");
    assert(ConfigGetParamInt(core, "Count") == -7);
    assert(!strcmp(ConfigGetParamString(core, "Profile"), "replacement"));
    assert(ConfigSetParameter(core, "Profile", M64TYPE_STRING, "12.5") == M64ERR_SUCCESS);
    assert(ConfigSaveFile() == M64ERR_SUCCESS && !ConfigHasUnsavedChanges(NULL));
    check_values(core);
}

static void check_frontend_options(m64p_handle video)
{
    const struct { const char *name; int value; } options[] = {
        {"ScreenWidth", 640}, {"ScreenHeight", 480}, {"R4300Emulator", 2},
        {"DisableExtraMem", 1}, {"BootDevice", 1}, {"Unmapped", 73},
    };
    for (size_t i = 0; i < sizeof(options) / sizeof(*options); ++i) {
        assert(ConfigSetDefaultInt(video, options[i].name, options[i].value, NULL) == M64ERR_SUCCESS);
        assert(ConfigGetParamInt(video, options[i].name) == options[i].value);
    }
    assert(ConfigSetDefaultBool(video, "64DD", 1, NULL) == M64ERR_SUCCESS);
    assert(ConfigGetParamBool(video, "64DD") == 1);
    assert(ConfigSetParameter(video, "64DD", M64TYPE_BOOL, &(int){0}) == M64ERR_SUCCESS);
    assert(ConfigGetParamBool(video, "64DD") == 0);
    CFG_HLE_GFX = 1;
    CFG_HLE_AUD = 0;
    assert(ConfigGetParamBool(video, "DisplayListToGraphicsPlugin") == 1);
    assert(ConfigGetParamBool(video, "AudioListToAudioPlugin") == 0);
    CFG_HLE_GFX = 0;
    CFG_HLE_AUD = 1;
    assert(ConfigGetParamBool(video, "DisplayListToGraphicsPlugin") == 0);
    assert(ConfigGetParamBool(video, "AudioListToAudioPlugin") == 1);
    assert(ConfigGetParamBool(video, "WaitForCPUHost") == 0);
    assert(ConfigGetParamBool(video, "SupportCPUSemaphoreLock") == 0);
    assert(ConfigGetParamBool(video, "Fullscreen") == 1);
    assert(ConfigGetParamBool(video, "VerticalSync") == 0);
    assert(ConfigGetParamBool(video, "FBO") == 1);
#ifdef HAVE_THR_AL
    assert(ConfigGetParamBool(video, "VIOverlay") == 1 && vi_queries == 1);
#endif
#ifdef HAVE_OPENGLES
    assert(ConfigGetParamInt(video, "AnisoFilter") == 0);
    assert(ConfigGetParamBool(video, "AnisotropicFiltering") == 0);
#else
    assert(ConfigGetParamInt(video, "AnisoFilter") == 1);
    assert(ConfigGetParamBool(video, "AnisotropicFiltering") == 1);
#endif
}

int main(void)
{
    extern unsigned short (*const swap16)(unsigned short);
    extern unsigned int (*const swap32)(unsigned int);
    extern unsigned long long (*const swap64)(unsigned long long);
    assert(swap16(0x8001) == 0x0180);
    assert(swap32(0x123456feu) == 0xfe563412u);
    assert(swap64(0x0123456789abcdefULL) == 0xefcdab8967452301ULL);
    assert(SetDebugCallback(on_error, &expected_error) == M64ERR_SUCCESS);
    check_uninitialized();
    assert(ConfigInit(NULL, NULL) == M64ERR_SUCCESS);
    assert(ConfigListSections(NULL, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigDeleteSection("Missing") == M64ERR_INPUT_NOT_FOUND);
    assert(ConfigRevertChanges(NULL) == M64ERR_INPUT_ASSERT);
    m64p_handle core = NULL;
    assert(ConfigOpenSection(NULL, &core) == M64ERR_INPUT_ASSERT && !core);
    assert(ConfigOpenSection("Core", NULL) == M64ERR_INPUT_ASSERT);
    check_sections((const char *[]){NULL});
    m64p_handle video = open_section("Video");
    open_section("audio");
    core = open_section("Core");
    assert(open_section("coRE") == core);
    assert(ConfigDeleteSection("Missing") == M64ERR_INPUT_NOT_FOUND);
    EXPECT_ERROR("Missing", ConfigHasUnsavedChanges("Missing") == 0);
    assert(ConfigListParameters(NULL, NULL, next_parameter) == M64ERR_INPUT_ASSERT);
    assert(ConfigListParameters(core, NULL, NULL) == M64ERR_INPUT_ASSERT);
    assert(ConfigRevertChanges("Core") == M64ERR_INPUT_NOT_FOUND);
    set_values(core);
    assert(ConfigInit("config", "data") == M64ERR_ALREADY_INIT);
    check_sections((const char *[]){"audio", "Core", "Video", NULL});
    check_values(core);
    assert(ConfigHasUnsavedChanges(NULL));
    assert(ConfigSaveFile() == M64ERR_SUCCESS && !ConfigHasUnsavedChanges(NULL));
    check_conversions(core);
    check_rejections(core);
    check_foreign_handle(core);
    check_snapshot(core);
    check_allocation_failures(open_section("Core"));
    check_frontend_options(video);
    assert(ConfigHasUnsavedChanges("Video") && !ConfigHasUnsavedChanges("Core"));
    assert(ConfigSaveFile() == M64ERR_SUCCESS && !ConfigHasUnsavedChanges(NULL));
    assert(ConfigShutdown() == M64ERR_SUCCESS);
    assert(live_allocations == 0);
    check_uninitialized();
    assert(ConfigInit("config", "data") == M64ERR_SUCCESS);
    check_sections((const char *[]){NULL});
    assert(!ConfigHasUnsavedChanges(NULL));
    assert(ConfigGetSharedDataFilepath(NULL) == NULL);
    assert(!strcmp(ConfigGetSharedDataFilepath("config.ini"), ""));
    assert(!ConfigGetUserConfigPath() && !ConfigGetUserDataPath() && !ConfigGetUserCachePath());
    assert(ConfigShutdown() == M64ERR_SUCCESS);
    assert(SetDebugCallback(NULL, NULL) == M64ERR_SUCCESS);
    return 0;
}
