#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <audio/audio_resampler.h>
#include <features/features_cpu.h>
#include <file/config_file_userdata.h>

/* A host with no saved plugin settings. Allocated defaults belong to the caller. */
int config_userdata_get_float(void *user, const char *key, float *out, float fallback)
{
    *out = fallback;
    return false;
}

int config_userdata_get_int(void *user, const char *key, int *out, int fallback)
{
    *out = fallback;
    return false;
}

static void *copy_default(const void *value, size_t size)
{
    void *copy = malloc(size);
    assert(copy);
    return memcpy(copy, value, size);
}

int config_userdata_get_float_array(void *user, const char *key, float **out, unsigned *len,
                                    const float *fallback, unsigned count)
{
    *out = copy_default(fallback, count * sizeof(float));
    *len = count;
    return false;
}

int config_userdata_get_int_array(void *user, const char *key, int **out, unsigned *len,
                                  const int *fallback, unsigned count)
{
    *out = copy_default(fallback, count * sizeof(int));
    *len = count;
    return false;
}

int config_userdata_get_string(void *user, const char *key, char **out, const char *fallback)
{
    *out = copy_default(fallback, strlen(fallback) + 1);
    return false;
}

void config_userdata_free(void *ptr)
{
    free(ptr);
}

uint64_t cpu_features_get(void)
{
    return RETRO_SIMD_SSE | RETRO_SIMD_SSE2;
}

/* Observe the plugin boundary while retaining the real allocator and DSP. */
static retro_resampler_t nearest;
static void *live;
static unsigned releases;

static void *open_nearest(const struct resampler_config *config, double bandwidth,
                          enum resampler_quality quality, resampler_simd_mask_t mask)
{
    assert(!live);
    assert(bandwidth == .5 && quality == RESAMPLER_QUALITY_LOWER);
    assert(mask == (RESAMPLER_SIMD_SSE | RESAMPLER_SIMD_SSE2));
    assert(config && config->get_float == config_userdata_get_float);
    assert(config->get_int == config_userdata_get_int);
    assert(config->get_float_array == config_userdata_get_float_array);
    assert(config->get_int_array == config_userdata_get_int_array);
    char *mode = NULL;
    assert(!config->get_string(NULL, "mode", &mode, "stereo"));
    assert(mode && !strcmp(mode, "stereo"));
    config->free(mode);
    live = nearest.init(config, bandwidth, quality, mask);
    return live;
}

static void close_nearest(void *state)
{
    assert(state && state == live);
    nearest.free(state);
    live = NULL;
    releases++;
}

static void check_registry(void)
{
    const retro_resampler_t *drivers[] = {&sinc_resampler, &nearest_resampler, &null_resampler};
    const char *names[] = {"sinc", "nearest", "null"};
    for (int i = 0; i < 3; i++) {
        const retro_resampler_t *driver = audio_resampler_driver_find_handle(i);
        assert(driver == drivers[i] && driver->api_version == RESAMPLER_API_VERSION);
        assert(!strcmp(audio_resampler_driver_find_ident(i), names[i]));
    }
    assert(!audio_resampler_driver_find_handle(3));
    assert(!audio_resampler_driver_find_ident(3));
}

static void check_names(void)
{
    extern bool (*const empty_string)(const char *);
    extern bool (*const same_string)(const char *, const char *);
    extern bool (*const different_string)(const char *, const char *);
    extern bool (*const same_folded)(const char *, const char *);
    extern bool (*const same_driver_name)(const char *, const char *);
    extern void (*const append_parentheses)(char *, const char *, size_t);

    char name[24] = "sinc";
    assert(empty_string(NULL) && empty_string("") && !empty_string(name));
    assert(!same_string(NULL, name) && !same_string(name, NULL));
    assert(same_string(name, "sinc") && different_string(name, "sin"));
    assert(!different_string(name, "sinc") && !same_string(name, "Sinc"));
    assert(!same_folded(NULL, name) && !same_folded(name, NULL));
    assert(same_folded(name, name) && same_folded(name, "SiNC") && !same_folded(name, "sink"));
    assert(!same_driver_name(NULL, name) && !same_driver_name(name, NULL));
    assert(same_driver_name(name, name));
    assert(same_driver_name(name, "SINC") && !same_driver_name(name, "sin"));
    append_parentheses(name, "high", sizeof(name));
    assert(!strcmp(name, "sinc (high)"));
    char short_name[9] = "sinc";
    short_name[8] = 'X';
    append_parentheses(short_name, "high", 8);
    assert(!strcmp(short_name, "sinc (h") && short_name[8] == 'X');
}

int main(void)
{
    check_names();
    const retro_resampler_t *driver = NULL;
    void *state = NULL;
    check_registry();
    nearest = nearest_resampler;
    nearest_resampler.init = open_nearest;
    nearest_resampler.free = close_nearest;

    assert(retro_resampler_realloc(&state, &driver, "NeArEsT", RESAMPLER_QUALITY_LOWER, .5));
    assert(driver == &nearest_resampler && state && state == live);
    const audio_frame_float_t input[] = {{0, 0}, {1, -1}, {.25f, -.5f}, {0, 0}, {-.75f, 1}};
    audio_frame_float_t output[4] = {0};
    struct resampler_data data = {.data_in = &input[0].l, .data_out = &output[0].l,
                                  .input_frames = 5, .ratio = .5};
    driver->process(state, &data);
    const audio_frame_float_t expected[] = {{.25f, -.5f}, {-.75f, 1}, {0, 0}, {0, 0}};
    assert(data.output_frames == 2 && !memcmp(output, expected, sizeof output));

    /* Reopening even the same driver must discard the old sampling phase. */
    char name[] = "nearest";
    assert(retro_resampler_realloc(&state, &driver, name, RESAMPLER_QUALITY_LOWER, .5));
    assert(driver == &nearest_resampler && state && state == live && releases == 1);
    data.input_frames = 2;
    driver->process(state, &data);
    assert(data.output_frames == 0 && !memcmp(output, expected, sizeof output));

    /* A failed replacement still releases the old plugin and clears both outputs. */
    assert(!retro_resampler_realloc(&state, &driver, "NuLl", RESAMPLER_QUALITY_NORMAL, 1));
    assert(!state && !driver && !live && releases == 2);

    assert(retro_resampler_realloc(&state, &driver, name, RESAMPLER_QUALITY_LOWER, .5));
    assert(driver == &nearest_resampler && state && state == live);
    assert(retro_resampler_realloc(&state, &driver, driver->ident, RESAMPLER_QUALITY_LOWER, .5));
    assert(driver == &nearest_resampler && state && state == live && releases == 3);

    /* An unpaired backend must not be dereferenced to release the old handle. */
    const retro_resampler_t *saved = driver;
    void *saved_state = state;
    driver = NULL;
    assert(retro_resampler_realloc(&state, &driver, "sinc", RESAMPLER_QUALITY_NORMAL, 1));
    assert(driver == &sinc_resampler && state && state != saved_state && releases == 3);
    saved->free(saved_state);
    assert(!live && releases == 4);
    const char *defaults[] = {NULL, "", "nearest-extra", "SINC"};
    for (size_t i = 0; i < sizeof defaults / sizeof *defaults; i++) {
        assert(retro_resampler_realloc(&state, &driver, defaults[i], RESAMPLER_QUALITY_NORMAL, 1));
        assert(driver == &sinc_resampler && state && !live && releases == 4);
    }
    driver->free(state);
    nearest_resampler = nearest;
    return 0;
}
