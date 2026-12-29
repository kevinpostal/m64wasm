#include <assert.h>
#include <string.h>
#include <audio/audio_resampler.h>

int main(void)
{
    const float input[] = {.5f, -.25f, -.75f, 1};
    float output[] = {-1, 1, 0, 0};
    const float expected[] = {-1, 1, 0, 0};
    struct resampler_data data = {.data_in = input, .data_out = output,
                                  .input_frames = 2, .ratio = 1};

    assert(null_resampler.api_version == RESAMPLER_API_VERSION);
    assert(!strcmp(null_resampler.short_ident, "null"));
    void *state = null_resampler.init(NULL, 1, RESAMPLER_QUALITY_NORMAL, 0);
    assert(!state);
    null_resampler.process(state, &data);
    null_resampler.free(state);
    assert(!data.output_frames && !memcmp(output, expected, sizeof output));
    assert(data.data_in == input && data.input_frames == 2);
    assert(data.data_out == output && data.ratio == 1);
    return 0;
}
